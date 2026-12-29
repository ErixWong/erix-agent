// TranscriptStore 契约测试套件（ADR-002，issue #78 分级修订）
// 任何 TranscriptStore 实现（库内置 memory/file、项目侧 MariaDB/PG 适配器）
// 都必须通过同一组断言。用法：
//   import { transcriptStoreContract } from "erix-agent/contract-tests";
//   transcriptStoreContract("mariadb", () => createMariaTranscriptStore(...));
// 实现特有行为（崩溃恢复/连接管理/清理）由实现方自行补充测试，不进契约。
//
// issue #78 capability 分级（原文）：必需方法只有 appendRound/load，其余通道都是可选 capability
// issue #1261（阶段 2-d 评审①）**改写了这一行**：必需面现在是四格
// `appendRound` / `load` / `appendEvent` / `loadEvents` —— 快照通道删除后 events 是账本
// 重算不出的事实的唯一归宿，缺席不再是合法降级（装配期 TypeError）。。
// issue #1261（store v2 阶段 2-d）：run-state 四方法（快照写 / 快照读 / 终态标记 / 终态读口）
// 连同 `<runId>.state.json` / `<runId>.status.json` 一起从契约里删除，本套件不再有那一组格子。
// issue #157 追加成对可选快路径探针（loadByDedupKey/loadMaxRound）：宿主 store
// 实现时 appendUserTurn 走零 load 点查路径，实现则必须与 load 事实一致（见下）。
//
// issue #739：可选性在**本套件内**做实（修前它只在头注释与装配校验里成立）。
// 修前的矛盾：可选 run-state 与读口能力需要在契约中成对守卫，不能因最小 store 缺席而报错，
// 也不能让内置实现删掉已声明能力时静默通过。
//
// 修后的口径（只此一处，别再抄第二份）：
//   1. run-state 能力名单直接引装配校验；run snapshot 的方法名单仅在本套件内定义；
//   2. 每一格可选能力的用例都走同一个守卫 `capabilityPresent`，而守卫**成对**：
//      整组方法缺席 ⇒ 判决记 `skipped`，用例直接返回（⇒ 最小 store 整套通过）；
//      整组方法在场 ⇒ 断言必须真跑完并调用 `capabilityAsserted` 记 `exercised`；
//      只实现半组 ⇒ 当场红（半组不是「可选」，是坏实现）；
//   3. 判决逐格记账，由收尾那条 `能力守卫成对` 用例按 `CAPABILITY_CELLS` 逐格核对，
//      并用第三个参数 `optionalCapabilities`（实现方自己声明提供哪些可选能力）钉住
//      「声明了却没跑过断言 ⇒ 红，点名能力与格子」——于是「内置 store 把某个可选实现删了」
//      不再在全绿里隐身（那正是原 :423 那个单向守卫的毛病，#730 记过账）。
//   4. **保证面 = 「到达 + 调用」，不是「断言有语义」**（issue #739 独立评审必修 2）：
//      账本与计数器能证明「这一格跑到了」、「该能力的方法真被调过」、「实现被删 / 声明未实现 / 半组」；
//      它**证不了**断言本身还有语义：把某格的 `assert.equal(await store.x("missing"), undefined)` 改成
//      `assert.ok(true)` 并让实现返回 `{ broken: true }`，本套件仍全绿（评审与本片均实测）。
//      断言语义由各格子自己负责，不要把「全绿」当成「断言很强」。
//   5. **契约套件不许写宿主对象**（同一评审必修 1）：计数与「写失败」临时桩都只落在
//      套件自己造的浅壳上（见 `countingView`），所以宿主把 store `Object.freeze` 起来照样能跑
//      （钉在 `test/store/frozen-store-contract.test.js`；修前它是 false-red：计数器挂不上去
//      ⇒ 调用计数恒 0 ⇒ 收尾格红）。

import test from "node:test";
import assert from "node:assert/strict";

import { foldMessageRows } from "../../src/store/message-rows.js";
/**
 * 计数浅壳（issue #739 独立评审必修 1）：把宿主 store 的 API 镜像到一个**套件自己的**对象上，
 * 方法逐个转发给宿主并计数；对壳的赋值（「写失败」格要临时换桩）只落在壳上，**不写宿主**。
 *
 * 为什么不用 `Proxy`：宿主常常把 store 面 `Object.freeze(createMyStore())`，而冻结后属性是
 * non-writable + non-configurable，`Proxy` 的 `get` trap 必须报告**同一个值**，返回包装函数会当场
 * `TypeError`——正是要支持的那类宿主用不了。所以用普通对象 + getter 镜像（可枚举性照搬）。
 * 修前的做法是直接往宿主对象上赋 wrapper：冻结 store 上赋值抛 `TypeError`，被 catch 吞掉
 * ⇒ 计数恒 0 ⇒ 收尾那条「实现 ⇒ 调用计数 > 0」的核对把一具好实现判成红（false-red）。
 *
 * @param {object} host 宿主 store（可以是被 `Object.freeze` 过的）
 * @param {Map<string, number>} calls 共享的调用计数器
 * @returns {object} 壳；非对象入参原样返回
 */
function countingView(host, calls) {
  if (host === null || typeof host !== "object") return host;
  const shell = {};
  /** 对壳的赋值（契约的「写失败」格）；不回落宿主。 */
  const overrides = new Map();
  /** 包装函数的缓存：保证同一个方法的引用稳定（`shell.load === shell.load`）。 */
  const wrappers = new Map();
  const seen = new Set();
  // 沿原型链收集（class 实现的宿主 store 方法在原型上，不是 own 属性）。
  for (let target = host; target != null && target !== Object.prototype; target = Object.getPrototypeOf(target)) {
    for (const key of Reflect.ownKeys(target)) {
      if (typeof key === "string" && key === "constructor") continue;
      if (seen.has(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (descriptor === undefined || typeof descriptor.value === "symbol") continue;
      seen.add(key);
      Object.defineProperty(shell, key, {
        enumerable: descriptor.enumerable,
        configurable: true,
        get() {
          if (overrides.has(key)) return overrides.get(key);
          const fn = host[key];
          if (typeof fn !== "function") return fn;
          const cached = wrappers.get(key);
          if (cached !== undefined && cached.fn === fn) return cached.wrapped;
          const wrapped = (...args) => {
            calls.set(key, (calls.get(key) ?? 0) + 1);
            return Reflect.apply(fn, host, args); // 透明转发：不 async 包装，宿主的抛错方式不改
          };
          wrappers.set(key, { fn, wrapped });
          return wrapped;
        },
        set(next) {
          overrides.set(key, next);
          wrappers.delete(key);
        },
      });
    }
  }
  return shell;
}

/**
 * 可选 capability 的**唯一名单**（issue #739）。run-state 组直接引装配校验，另三组是同样「实现时才测」的
 * 读口：`loadRawRows`（#714）、
 * `loadByDedupKey`+`loadMaxRound`（#157，成对）。issue #1255（store v2 2-a）加第四组：`events` 通道
 * （`appendEvent`+`loadEvents`，成对）——内置 store 经语义核心整组提供；宿主只给必需面时逐格记 skipped。
 *
 * ⚠ 组的语义是**整组**：组内方法要么全实现要么全不提供，半组 = 契约违规（守卫当场红）。
 * （issue #1261 起 run-state 两组已删，这条「整组要么全给要么全不给」的规矩仍适用于其余三组）
 * 契约正文写明的 legacy 回退（快照里自带 `state`），而不是被判成半组。
 *
 * @type {Record<string, readonly string[]>}
 */
const OPTIONAL_CAPABILITIES = Object.freeze({
  rawRows: Object.freeze(["loadRawRows"]),
  fastPathProbes: Object.freeze(["loadByDedupKey", "loadMaxRound"]),
});

/**
 * issue #1261（store v2 阶段 2-d 评审①）：`events` 通道**升为必需契约面** —— 快照通道删除后，
 * 它是「账本重算不出来的事实」（白板 / todo / 语义槽 / 两格一次性配额 / 折叠通道降级）的唯一
 * durable 归宿。必需面不走「可选能力 + 格子判决账」那套（缺席不再记 `skipped` 静默放过，而是
 * 当场红）：四格改记进 `requiredVerdicts`，既要求方法在场，也要求四格**真跑过**。
 * 与 `src/assembly-validators.js#TRANSCRIPT_STORE_METHODS` 同一口径（那里是装配期 TypeError）。
 */
const REQUIRED_TRANSCRIPT_METHODS = Object.freeze([
  "appendRound",
  "load",
  "appendEvent",
  "loadEvents",
  // issue #1270（store v2 阶段 3-a-1）：messages 通道升为必需面（方法对 + 五格）。
  "appendMessage",
  "loadMessages",
]);

/** 必需 events 通道的四格：任何一格没真跑过 ⇒ 收尾那条用例红（不许靠跳过蒙过）。 */
const REQUIRED_EVENT_CELLS = Object.freeze([
  "events-append-load-order",
  "events-idempotent-replay",
  "events-dedup-conflict",
  "events-write-guards",
]);

/**
 * issue #1270（store v2 阶段 3-a-1）：必需 messages 通道的五格（幂等/冲突/`extId` 唯一/守卫/往返）。
 * 与 events 同档——方法在场不够，五格必须逐格真跑过（删任一格子 ⇒ 收尾那条红）。
 */
const REQUIRED_MESSAGE_CELLS = Object.freeze([
  "messages-append-load-order",
  "messages-idempotent-replay",
  "messages-dedup-conflict",
  "messages-extid-uniqueness",
  "messages-write-guards",
]);

/**
 * 每个可选能力的**守卫格子清单**（issue #739）：清单是判据，收尾那条 `能力守卫成对`
 * 用例逐格核对判决账。少一格（守卫被绕过/被删/用例被删）⇒ 红；多一格（新用例没登记）⇒ 红。
 * 同一个格子可以横跨多个能力，
 * 账本的键是 `<能力>|<格子>`，所以格子名可以在不同能力下重复。
 *
 * @type {Record<string, readonly string[]>}
 */
const CAPABILITY_CELLS = Object.freeze({
  rawRows: Object.freeze(["raw-rows-same-source-as-load"]),
  fastPathProbes: Object.freeze(["probe-consistency-with-load", "probe-nullish-predicate"]),
});

const ROUND_1 = {
  round: 1,
  ts: "2026-08-29T00:00:00.000Z",
  messages: [
    { role: "user", content: [{ type: "text", text: "inspect files" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "list", input: { path: "." } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "README.md" }] },
  ],
};
const ROUND_2 = {
  round: 2,
  ts: "2026-08-29T00:01:00.000Z",
  messages: [{ role: "assistant", content: [{ type: "text", text: "summary" }] }],
};

/**
 * @param {string} label 实现名（测试标题前缀）
 * @param {() => object | Promise<object>} createStore 每次调用返回干净的新 store
 * @param {{ optionalCapabilities?: string[] }} [options] `optionalCapabilities`：本实现**声明**
 *   提供的可选能力名（`OPTIONAL_CAPABILITIES` 的键）。声明了却没在任何格子上跑出 `exercised`
 *   判决 ⇒ 收尾用例红（内置 memory/file store 因此把 `rawRows`
 *   声明出来：删掉任一实现就会红，而不是被守卫静默跳过）。不声明 ⇒ 只按 store 实测面核对
 *   「实现了就必须真断言」，最小实现（只 `appendRound` + `load`）整套通过。
 */
export function transcriptStoreContract(label, createStore, options = {}) {
  const declaredCapabilities = options?.optionalCapabilities === undefined
    ? undefined
    : new Set(options.optionalCapabilities);
  /** 逐格判决账（`<能力>|<格子>` → pending|exercised|skipped|fallback）。 */
  const verdicts = new Map();
  /** 调用计数器（方法名 → 次数）：把「内置 store 确实实现了 ⇒ 这些方法真的被调过」钉死。 */
  const calls = new Map();
  /** 本 label 的统一入口：每个用例拿到的 store 都是计数壳，宿主对象一个字段也不写。 */
  const traced = async () => countingView(await createStore(), calls);

  const verdictKey = (capability, cell) => `${capability}|${cell}`;

  /** 整组实现 ⇒ true；整组缺席 ⇒ false；半组 ⇒ 当场红（点名缺哪几个方法）。 */
  function probeCapability(store, capability) {
    const methods = OPTIONAL_CAPABILITIES[capability];
    assert.ok(methods !== undefined, `${label}: ${capability} 不在 OPTIONAL_CAPABILITIES 名单里（守卫写错了能力名）`);
    const present = methods.filter((method) => typeof store?.[method] === "function");
    const missing = methods.filter((method) => !present.includes(method));
    if (present.length > 0 && missing.length > 0) {
      assert.fail(`${label}: 可选能力 ${capability} 是半实现——有 ${present.join("/")}，缺 ${missing.join("/")}；整组实现或整组不提供（半组不是「可选」）`);
    }
    return present.length === methods.length;
  }

  function recordVerdict(capability, cell, outcome) {
    const key = verdictKey(capability, cell);
    const previous = verdicts.get(key);
    assert.ok(previous === undefined || previous === "pending",
      `${label}: 守卫格子 ${key} 被记了第二次判决（上一次：${String(previous)}，本次：${outcome}）——一个格子对同一能力只能有一个判决`);
    verdicts.set(key, outcome);
  }

  /** 能力守卫（成对）：true ⇒ 本格子必须真跑断言，跑完调用 `capabilityAsserted`；false ⇒ 已记 `skipped`。 */
  function capabilityPresent(store, capability, cell) {
    const present = probeCapability(store, capability);
    recordVerdict(capability, cell, present ? "pending" : "skipped");
    return present;
  }
  /** 断言真的跑完了（不调用 ⇒ 判决停在 `pending`，收尾用例红：守卫把「实现了」当「测过了」）。 */
  function capabilityAsserted(capability, cell) {
    recordVerdict(capability, cell, "exercised");
  }

  // issue #1261（评审①）：必需面的判决账 —— 与可选能力的 `verdicts` 分开，语义不同：
  // 可选面缺席记 `skipped` 合法，必需面缺席**直接红**。
  /** @type {Map<string, string>} */
  const requiredVerdicts = new Map();
  /** 必需方法必须在场（缺一个当场红，不再 `return` 跳过整格）：events（#1261 起）与 messages
   *  （#1270 起）都是必需面，二者同一份账、同一条判决 ⇒ 合并成一个断言（评审 P3）。 */
  function assertRequiredMethods(store) {
    const missing = REQUIRED_TRANSCRIPT_METHODS
      .filter((method) => typeof store?.[method] !== "function");
    assert.deepEqual(missing, [],
      `${label}: 必需契约面缺方法 ${missing.join("/")} —— appendRound / load / appendEvent / `
      + "loadEvents / appendMessage / loadMessages 都是必需面（#1261 起 events、#1270 起 messages 不再是可选能力）");
  }
  /** 记一格「必需 events 守卫真跑过了」。 */
  function requiredCell(cell) {
    assert.ok(REQUIRED_EVENT_CELLS.includes(cell), `${label}: 未登记的必需格子 ${cell}`);
    assert.ok(!requiredVerdicts.has(cell), `${label}: 必需格子 ${cell} 被记了第二次判决`);
    requiredVerdicts.set(cell, "exercised");
  }
  /** 记一格「必需 messages 守卫真跑过了」。 */
  function requiredMessageCell(cell) {
    assert.ok(REQUIRED_MESSAGE_CELLS.includes(cell), `${label}: 未登记的必需 messages 格子 ${cell}`);
    assert.ok(!requiredVerdicts.has(cell), `${label}: 必需格子 ${cell} 被记了第二次判决`);
    requiredVerdicts.set(cell, "exercised");
  }
  test(`${label}: append/load 往返保真（块结构与元数据）`, async () => {
    const store = await traced();
    await store.appendRound("run-1", ROUND_1);
    await store.appendRound("run-1", ROUND_2);

    const loaded = await store.load("run-1");
    assert.equal(loaded.length, 2);
    assert.deepEqual(loaded[0].messages, ROUND_1.messages);
    assert.deepEqual(loaded[1].messages, ROUND_2.messages);
    assert.equal(loaded[0].round, 1);
    assert.equal(loaded[0].ts, ROUND_1.ts);
  });

  test(`${label}: load 保留同 round 记录的持久化追加顺序`, async () => {
    const store = await traced();
    const runId = "same-round-order-run";
    const engineKey = `${runId}:engine:round:2`;
    const inputKey = `${runId}:input:m1`;
    await store.appendRound(runId, {
      round: 2,
      dedupKey: engineKey,
      messages: [{ role: "assistant", content: [{ type: "text", text: "engine round" }] }],
    });
    await store.appendRound(runId, {
      round: 2,
      dedupKey: inputKey,
      messages: [{ role: "user", content: [{ type: "text", text: "pre-written user row" }] }],
    });

    const loaded = await store.load(runId);
    assert.deepEqual(loaded.map((record) => record.dedupKey), [engineKey, inputKey]);
    assert.deepEqual(
      loaded.flatMap((record) => record.messages ?? [])
        .map((message) => message.content?.[0]?.text),
      ["engine round", "pre-written user row"],
    );
  });

  test(`${label}: RoundRecord 与 message 未知字段及 source 标记完整往返`, async () => {
    const store = await traced();
    const record = {
      round: 3,
      ts: "2026-08-29T00:03:00.000Z",
      unknownRoundField: { retained: true },
      // issue #171：`__` 前缀是宿主保留记账命名空间（引擎不产出也不消费），
      // 但对保真而言它仍是普通未知字段：必须原样往返。
      __hostLedger: { hostWritten: ["unknownRoundField"] },
      messages: [{
        role: "user",
        meta: { source: "judge-control", hostMetadata: { retained: true } },
        content: [{ type: "text", text: "direction hint", unknownBlockField: 1 }],
        unknownMessageField: ["retained"],
      }],
    };

    await store.appendRound("fidelity-run", record);

    assert.deepEqual((await store.load("fidelity-run"))[0], record);
  });

  test(`${label}: load 未知 runId 返回空数组`, async () => {
    const store = await traced();
    assert.deepEqual(await store.load("nonexistent-run"), []);
  });

  test(`${label}: 多 runId 隔离`, async () => {
    const store = await traced();
    await store.appendRound("run-a", ROUND_1);
    await store.appendRound("run-b", ROUND_2);

    assert.equal((await store.load("run-a")).length, 1);
    assert.equal((await store.load("run-b")).length, 1);
    assert.equal((await store.load("run-a"))[0].round, 1);
    assert.equal((await store.load("run-b"))[0].round, 2);
  });

  // 载体已退役（#838 S2），上述两格随之退役。

  test(`${label}: round 0 种子记录与保序（初始消息入档，loop resume 依赖）`, async () => {
    const store = await traced();
    await store.appendRound("run-1", {
      round: 0,
      ts: "2026-08-29T00:00:00.000Z",
      messages: [{ role: "user", content: [{ type: "text", text: "seed initial context" }] }],
    });
    await store.appendRound("run-1", ROUND_1);
    await store.appendRound("run-1", ROUND_2);

    const loaded = await store.load("run-1");
    assert.deepEqual(loaded.map((r) => r.round), [0, 1, 2]);
  });

  // ---- issue #401：折叠义务（宿主 store 的 `load()` 必须返回折叠形状）-----------------------
  // 折叠义务在**宿主侧**：引擎写侧一条消息落一行（`kind:"message"` + `seq`，分片带 `partOf`），
  // `load()` 必须在返回前把它们折回轮载体行。在此之前本套件**一格折叠判据都没有**
  // （`grep -c 'kind: "message"' test/contract/transcript-store.js` 当时 = 0），于是 erix-station 那种
  // 「全绿但没折」的自研 store 能安静地过完整个套件，而 resume 侧的时间线从 `[ok]` 掉成 `[pending]`。
  // 实现在包根：`foldMessageRows`（issue #401 R1 导出），宿主可直接用，也可自己重写（口径见契约）。
  const foldRunId = "fold-run";
  const textBlock = (text) => ({ type: "text", text });
  const foldCarrier = (round, messages) => ({
    round,
    ts: "2026-08-29T00:10:00.000Z",
    dedupKey: `${foldRunId}:engine:round:${String(round)}`,
    roundKey: `${foldRunId}:round:${String(round)}`,
    ...(messages === undefined ? {} : { messages }),
  });
  const foldMessageRow = (round, seq, message, extra = {}) => ({
    round,
    ts: "2026-08-29T00:10:00.000Z",
    kind: "message",
    seq,
    dedupKey: `${foldRunId}:msg:${String(round)}:${String(seq)}`,
    messages: [message],
    ...extra,
  });
  // 一轮的真实形状：载体行（只留元数据）+ 三条消息行（assistant 带 tool_use、user 带 tool_result、
  // 第二条 tool_result 是**分片**：`partOf` 指认前一条消息行的 key）。
  // issue #439 A：每条消息行有自己的 `ts`（引擎每条消息落盘时就写），折叠后的每条逻辑消息必须
  // 带上**它自己那一行**的 `ts`（分片折回的那条取**首片**的），否则宿主拿 `load()` 做时间线/延迟
  // 分析时，凡是被折叠过的消息都没有时间戳（载体行自己的 `ts` 是轮行落盘时刻）。
  const foldTs = (second) => `2026-08-29T00:10:${String(second).padStart(2, "0")}.000Z`;
  const foldRound = (round) => {
    const useId = `tool-${String(round)}`;
    const rows = [
      foldCarrier(round),
      foldMessageRow(round, 0, { role: "user", content: [textBlock("inspect files")] }, { ts: foldTs(1) }),
      foldMessageRow(round, 1, {
        role: "assistant",
        content: [{ type: "tool_use", id: useId, name: "list", input: { path: "." } }],
      }, { ts: foldTs(2) }),
      foldMessageRow(round, 2, {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: useId, content: "README.md" }],
      }, { ts: foldTs(3) }),
      foldMessageRow(round, 3, {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `${useId}-b`, content: "src" }],
      }, { ts: foldTs(4), partOf: `${foldRunId}:msg:${String(round)}:2` }),
    ];
    const expected = [
      // #261127-15：折叠除了 `ts` 还 stamp **本轮内稳定位置** `round_no` + `msg_seq`（消息行取 `row.seq`，
      // 分片折回的那条取**首片**的 seq——与 `ts` 同一纪律）；这是 `recallEvidence` 的行主键。
      {
        role: "user",
        content: [textBlock("inspect files")],
        ts: foldTs(1),
        round_no: round,
        row_key: `${foldRunId}:msg:${String(round)}:0`,
        msg_seq: 0,
      },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: useId, name: "list", input: { path: "." } }],
        ts: foldTs(2),
        round_no: round,
        row_key: `${foldRunId}:msg:${String(round)}:1`,
        msg_seq: 1,
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: useId, content: "README.md" },
          { type: "tool_result", tool_use_id: `${useId}-b`, content: "src" },
        ],
        // 分片折回的那条聚合消息取**首片**（seq 2）的 ts，不是末片（seq 3）的 —— issue #439 A。
        ts: foldTs(3),
        // 分片折回的那条取**首片**的行身份（seq 2）——与 `ts` 同一纪律。
        round_no: round,
        row_key: `${foldRunId}:msg:${String(round)}:2`,
        msg_seq: 2,
      },
    ];
    return { rows, expected };
  };

  test(`${label}: 折叠——消息行按 seq 折回载体行，partOf 分片接进目标消息（issue #401）`, async () => {
    const store = await traced();
    const { rows, expected } = foldRound(2);
    for (const row of rows) await store.appendRound(foldRunId, row);

    const loaded = await store.load(foldRunId);
    assert.equal(loaded.length, 1,
      `折叠后该轮只剩载体一行（消息行不得以独立行留在数组里）；实测 ${String(loaded.length)} 行：`
      + JSON.stringify(loaded.map((record) => record.dedupKey)));
    assert.equal(loaded[0].dedupKey, `${foldRunId}:engine:round:2`, "正文折回的载体就是那条轮行");
    assert.deepEqual(loaded[0].messages, expected,
      "正文按 `seq` 拼回，且 `partOf` 的分片要**接进目标消息**（同一 content 数组），而不是并列成第二条 user 消息");
  });

  test(`${label}: 折叠幂等——已折叠的账本再读一次逐字一致（issue #401）`, async () => {
    const store = await traced();
    const { rows, expected } = foldRound(3);
    for (const row of rows) await store.appendRound(foldRunId, row);

    const first = await store.load(foldRunId);
    const second = await store.load(foldRunId);
    assert.deepEqual(first, second, "同一个账本读两次必须逐字相同（折叠层不得带状态）");
    assert.deepEqual(first[0].messages, expected, "两次读都必须是折叠后的形状");
  });

  test(`${label}: 折叠守卫——宿主「两份都留」时正文不得翻倍（issue #401）`, async () => {
    const store = await traced();
    // 宿主 materializer 自己折了一份（载体行已经带正文），又把原始消息行一起交回去。
    // 按 R3 的规则：该轮载体已有正文 ⇒ 这一轮跳过（消息行当重复副本丢弃），正文条数不得翻倍。
    const { rows, expected } = foldRound(4);
    await store.appendRound(foldRunId, { ...rows[0], messages: expected });
    for (const row of rows.slice(1)) await store.appendRound(foldRunId, row);

    const loaded = await store.load(foldRunId);
    const carrier = loaded.find((record) => record.dedupKey === `${foldRunId}:engine:round:4`);
    assert.ok(carrier !== undefined, "载体行必须在场");
    assert.deepEqual(carrier.messages, expected,
      `「两份都留」再折一遍不得让同一轮正文出现两次（实测过的坏法：r1 = assistant+user+assistant+user）；`
      + `实测：${JSON.stringify(carrier.messages)}`);
    assert.equal(loaded.length, 1, "消息行是重复副本，不得作为独立行留在数组里");
  });

  // issue #1251（store 审计 P1-3 / D10 判据一，`store-audit.md:332`）：**两个 store 读结果一致**
  // 这条不变量的端口级钉子。序列：一条 `kind:"message"` 行 + 一条同轮载体行，载体的那份正文只比
  // 消息行多一个值为 `undefined` 的成员（宿主/序列化链路里最常见的「形状相同、字节不同」）。折叠
  // 守卫判「这一轮是否已折过」用的是逐字段深比较（剥信封字段）；`undefined` 成员在 JSON 落盘时天然
  // 消失，但若 store 的入账快照用 `structuredClone` 这类「留住 undefined」的克隆，载体那份就与折出
  // 来的那份**不相等** ⇒ 守卫失效、消息行被再拼一遍 ⇒ 同一序列 memory 读出 2 条、file 读出 1 条。
  // 端口承诺的是 **JSON 值相等**（issue #183 裁决 6 同一条纪律，payload 指纹也照 `JSON.stringify`
  // 的取舍算）⇒ 入账/读出的值域必须是 JSON 值域：`undefined` 成员、`Date` 这类非 JSON 值不得被
  // store 单方面留住。宿主适配器同样受这条约束：写入带 `undefined` 成员的记录时，读面要么把它抹掉
  // （JSON 介质天然如此），要么在 `load()` 前抹掉——总之不得让它打穿折叠守卫。
  test(`${label}: undefined 成员不得打穿折叠守卫——入账/读出值域是 JSON 值域（issue #1251 判据一）`, async () => {
    const store = await traced();
    const runId = "json-value-domain-1251";
    const message = { role: "user", content: [{ type: "text", text: "x" }] };
    // 先落消息行，再落同轮载体行：载体带的那份正文 = 消息行正文 + 一个 `undefined` 成员。
    await store.appendRound(runId, { round: 1, dedupKey: `${runId}:msg:1:0`, kind: "message", seq: 0, messages: [message] });
    await store.appendRound(runId, {
      round: 1, roundKey: `${runId}:engine:round:1`, dedupKey: `${runId}:engine:round:1`,
      messages: [{ ...message, meta: undefined }],
    });
    const loaded = await store.load(runId);
    const messages = loaded.flatMap((record) => record.messages ?? []);
    assert.equal(messages.length, 1,
      `载体已带这一轮的正文 ⇒ 消息行必须被判成重复副本丢弃（实测拼出 ${String(messages.length)} 条：`
      + `store 把值为 undefined 的成员留进了值域，把两份本应相等的正文判成了不等——入账快照请走 JSON 往返）`);
    // 读出侧同一条纪律：宿主把带 `undefined` 成员的记录写进来，读面不得把它养回来（否则
    // 「落盘行形状 = JSON 值」的端口承诺只对一半的 store 成立）。
    await store.appendRound(runId, {
      round: 2, dedupKey: `${runId}:plain:2`, messages: [], note: undefined, when: undefined,
    });
    const raw = await (typeof store.loadRawRows === "function"
      ? store.loadRawRows(runId)
      : store.load(runId));
    const second = raw.find((record) => record.dedupKey === `${runId}:plain:2`);
    assert.ok(second !== undefined, "round 2 的行必须读得回来");
    for (const field of ["note", "when"]) {
      // 评审 P2：`Object.hasOwn(x, f) && x[f] !== undefined` 对「字段在、值为 undefined」是 false，
      // 那种形状照样过 —— 钉不住承诺的「该成员消失」。直接断它**不在**（JSON 值域没有 undefined）。
      assert.equal(Object.hasOwn(second, field), false,
        `读出的行里不得有字段 ${field}（值为 undefined 的成员不是 JSON 值域，读面必须把它丢掉）`);
    }
  });

  // issue #458：折叠层的**块类型无关性**。写侧一条消息一行是逐条落盘的，thinking 行与 tool_use 行
  // 和 text 行走的是同一条路；但折叠实现只要偷一下懒（只把带 text 的行当正文），宿主与 resume
  // 侧看到的就是一场“模型见过、档案里拼不出来”：thinking 与工具调用整块消失，而格数看起来还是“对了”。
  // 本仓库没有「墓碑行」这个概念（`deleteMessage` 不在这层的职责里），因此本格只钉“不占行 + 块不丢”两条。
  test(`${label}: 折叠——thinking/tool_use 行同样不占独立行且整块保留（issue #458）`, async () => {
    const store = await traced();
    const round = 7;
    const useId = `tool-${String(round)}`;
    const rows = [
      foldCarrier(round),
      foldMessageRow(round, 0, { role: "user", content: [textBlock("go")] }, { ts: foldTs(11) }),
      foldMessageRow(round, 1, {
        role: "assistant",
        content: [{ type: "thinking", thinking: "先看一下目录", signature: "sig-1" }],
      }, { ts: foldTs(12) }),
      foldMessageRow(round, 2, {
        role: "assistant",
        content: [{ type: "tool_use", id: useId, name: "list", input: { path: "src" } }],
      }, { ts: foldTs(13) }),
      foldMessageRow(round, 3, {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: useId, content: "ok" }],
      }, { ts: foldTs(14) }),
    ];
    const expected = [
      // #261127-15：同 `foldRound`——位置戳逐条跟上（块类型无关，thinking / tool_use 一样 stamp）。
      {
        role: "user",
        content: [textBlock("go")],
        ts: foldTs(11),
        round_no: round,
        row_key: `${foldRunId}:msg:${String(round)}:0`,
        msg_seq: 0,
      },
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "先看一下目录", signature: "sig-1" }],
        ts: foldTs(12),
        round_no: round,
        row_key: `${foldRunId}:msg:${String(round)}:1`,
        msg_seq: 1,
      },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: useId, name: "list", input: { path: "src" } }],
        ts: foldTs(13),
        round_no: round,
        row_key: `${foldRunId}:msg:${String(round)}:2`,
        msg_seq: 2,
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: useId, content: "ok" }],
        ts: foldTs(14),
        round_no: round,
        row_key: `${foldRunId}:msg:${String(round)}:3`,
        msg_seq: 3,
      },
    ];
    for (const row of rows) await store.appendRound(foldRunId, row);

    const loaded = await store.load(foldRunId);
    assert.equal(loaded.length, 1,
      `四条消息行（含只有 thinking 与只有 tool_use 的两条）一律不得作为独立行留在数组里；实测 ${String(loaded.length)} 行：`
      + JSON.stringify(loaded.map((record) => record.dedupKey)));
    assert.deepEqual(loaded[0].messages, expected,
      "thinking / tool_use / tool_result 整块必须按 seq 原样折回（不得只折 text 块、不得改字段形状）");
    const blocks = loaded[0].messages.flatMap((message) => message.content.map((block) => block.type));
    assert.ok(blocks.includes("thinking") && blocks.includes("tool_use"),
      `thinking 与 tool_use 块不得在折叠层被丢掉（实测内容块序列：${blocks.join(" > ")}）`);
    // 引擎与宿主拼时间线用的就是这一个口径：折叠后的总条数必须等于“一条逻辑消息一项”的条数。
    assert.equal(loaded.flatMap((record) => record.messages ?? []).length, expected.length,
      "折叠后 flatMap(record => record.messages) 的条数必须等于消息行数（不新增、不丢失）");
  });

  // issue #714：可选**原始行读口** `loadRawRows`（anchor probe）。引擎用它给「账本中段悬空的
  // `tool_use`」补桩找 `partOf` 锚点：`load()` 折叠之后，已完成轮的首片消息行被吸进载体、寻址不到；
  // 把**未折叠行**交出来就够了（折叠只是读侧变换，原始行从未消失）。判据只有一条：**与 `load()` 同源**
  // —— 对它跑一遍 `foldMessageRows` 必须逐字等于 `load()`。宿主最小实现可以不提供（缺它就退回修前口径）。
  test(`${label}: 可选原始行读口 loadRawRows 与 load 同源（实现时，issue #714）`, async () => {
    const store = await traced();
    if (!capabilityPresent(store, "rawRows", "raw-rows-same-source-as-load")) return; // 可选能力：最小实现不提供
    const { rows } = foldRound(5);
    for (const row of rows) await store.appendRound(foldRunId, row);

    const raw = await store.loadRawRows(foldRunId);
    assert.equal(raw.length, rows.length,
      `原始行读口必须交出**未折叠**的全部行（实测 ${String(raw.length)} 行，应为 ${String(rows.length)}）`);
    assert.deepEqual(raw.map((record) => record.dedupKey ?? record.roundKey),
      rows.map((row) => row.dedupKey),
      "顺序与落盘顺序一致（它是 `load()` 的输入，不是另一套读法）");
    assert.deepEqual(foldMessageRows(raw), await store.load(foldRunId),
      "对它跑一遍折叠层必须逐字等于 `load()`（两个读口同源，否则锚点算在一份账本、上下文折自另一份）");
    assert.deepEqual(await store.loadRawRows("missing-raw-run"), [], "未知 runId 返回空数组");
    capabilityAsserted("rawRows", "raw-rows-same-source-as-load");
  });

  test(`${label}: folded/foldedPayload 元数据往返`, async () => {
    const store = await traced();
    const payload = [
      { role: "user", content: [{ type: "text", text: "early" }] },
      { role: "assistant", content: [{ type: "text", text: "reply" }] },
    ];
    await store.appendRound("run-1", {
      round: 5, folded: true, ts: "2026-08-29T00:05:00.000Z", messages: ROUND_2.messages, foldedPayload: payload,
    });

    const loaded = await store.load("run-1");
    assert.equal(loaded[0].folded, true);
    assert.deepEqual(loaded[0].foldedPayload, payload);
  });

  // issue #157 可选快路径探针一致性：appendUserTurn 在宿主 store 实现
  // loadByDedupKey/loadMaxRound 时走点查快路径（全程不调 load）。两者必须
  // 成对实现（缺一如缺二，引擎回退全量 load）；实现则必须与 appendRound/load
  // 的既有事实一致，否则快路径与慢路径会得出不同结论。
  test(`${label}: 可选快路径探针 loadByDedupKey/loadMaxRound 与 load 事实一致（实现时）`, async () => {
    const store = await traced();
    if (!capabilityPresent(store, "fastPathProbes", "probe-consistency-with-load")) return; // 未实现：回退全量 load，由上方必需用例覆盖。

    // 未命中：返回 null/undefined，不抛错。
    const miss = await store.loadByDedupKey("probe-run", "probe-run:input:none");
    assert.ok(miss === null || miss === undefined, "未命中必须返回 null/undefined");

    // 命中：返回整条已存在记录，与 load 结果逐字段保真（含未知字段）。
    const record = {
      round: 4,
      ts: "2026-08-29T00:04:00.000Z",
      dedupKey: "probe-run:input:m1",
      roundKey: "probe-run:input:m1",
      hostColumn: { retained: true },
      messages: [{ role: "user", content: [{ type: "text", text: "probed" }] }],
    };
    await store.appendRound("probe-run", record);
    assert.deepEqual(await store.loadByDedupKey("probe-run", record.dedupKey), record);
    // dedupKey 缺失时回退 roundKey 匹配（与 appendUserTurn 慢路径判据一致）。
    const roundKeyOnly = { round: 6, roundKey: "probe-run:input:m2", messages: [] };
    await store.appendRound("probe-run", roundKeyOnly);
    assert.deepEqual(await store.loadByDedupKey("probe-run", roundKeyOnly.roundKey), roundKeyOnly);

    // loadMaxRound：与 load 结果的 Math.max(0, 安全整数 round…) 等价。
    assert.equal(await store.loadMaxRound("probe-run"), 6);
    // 空 store：null/undefined/负数（appendUserTurn 均派生 round 0）。
    const empty = await store.loadMaxRound("probe-run-empty");
    assert.ok(empty === null || empty === undefined || (typeof empty === "number" && empty < 0),
      "空 store 的 loadMaxRound 必须返回 null/undefined/负数");
    // 非空 store 边界（issue #171）：必须返回 ≥0 的安全整数，
    // 负数/null/undefined 只是空 store 信号，不得作为真实 round 返回。
    const nonEmpty = await store.loadMaxRound("probe-run");
    assert.ok(Number.isSafeInteger(nonEmpty) && nonEmpty >= 0,
      `非空 store 的 loadMaxRound 必须返回 ≥0 的安全整数，实际：${String(nonEmpty)}`);
    capabilityAsserted("fastPathProbes", "probe-consistency-with-load");
  });

  // issue #171：loadByDedupKey 的判据必须是 nullish 回退，不是 OR。
  // 分叉数据：同一条 record 同时带有不等值的 dedupKey 与 roundKey。
  //   ?? （契约正文 + src/store/append-user-turn.js 全量路径）：只看 dedupKey，
  //      按 roundKey 的值查询判 miss。
  //   OR （0.17.0 升级指南旧 sketch）：按 roundKey 的值查询判 hit——快路径多
  //      命中会让 appendUserTurn 直接返回 written:false，这一轮静默不追加，
  //      不报错也不降级。本用例永久锁住 nullish 语义：宿主写成 OR 会在这里红。
  test(`${label}: loadByDedupKey 按 nullish 判据匹配（dedupKey 存在时绝不回退 roundKey，#171）`, async () => {
    const store = await traced();
    if (!capabilityPresent(store, "fastPathProbes", "probe-nullish-predicate")) return; // 未实现快路径：由全量路径覆盖

    const record = {
      round: 8,
      ts: "2026-08-29T00:08:00.000Z",
      dedupKey: "nullish-run:A",
      roundKey: "nullish-run:B",
      messages: [{ role: "user", content: [{ type: "text", text: "two keys" }] }],
    };
    await store.appendRound("nullish-run", record);

    // 按 dedupKey 查：命中并返回完整记录。
    assert.deepEqual(await store.loadByDedupKey("nullish-run", record.dedupKey), record);

    // 按 roundKey 的值查：必须判 miss（?? 不回退）。
    const byRoundKey = await store.loadByDedupKey("nullish-run", record.roundKey);
    assert.ok(byRoundKey === null || byRoundKey === undefined,
      "record 已有 dedupKey 时，按 roundKey 值查询必须判 miss（nullish 判据，非 OR）");

    // 一般化：探针结论逐值等于全量路径的 ?? 判据，两路径不得给出不同答案。
    const records = await store.load("nullish-run");
    const fullPathHit = (probe) => records.find((r) => (r.dedupKey ?? r.roundKey) === probe);
    for (const probe of [record.dedupKey, record.roundKey, "nullish-run:absent"]) {
      const probed = await store.loadByDedupKey("nullish-run", probe);
      assert.deepEqual(probed ?? null, fullPathHit(probe) ?? null,
        `loadByDedupKey(${probe}) 与全量 load 的 ?? 判据结论不一致`);
    }
    capabilityAsserted("fastPathProbes", "probe-nullish-predicate");
  });

  // ---- issue #326 事实①：同 key 的幂等/冲突判据 -------------------------------------------
  // 修前：`appendRound` 只看 key——同 key 带不同 payload 也被**静默接受**（第二次的正文既
  // 不落盘也不报错，memory 侧 `records.some(...)` 直接 return、file 侧 `entry.keys.has(key)`
  // 直接 return false）。修后：同 key + 同 payload → 幂等 no-op（与修前一致）；同 key + 异
  // payload → 抛带 key 与两份 payload 指纹的冲突错（`code = "dedup_payload_conflict"`）。
  // 两侧误判方向不是对称的：**把本来幂等的重放误判成冲突比漏判更糟**，所以下面把
  // 「什么不算冲突」（字段顺序、顶层 ts/round）钉得比「什么算冲突」更死。
  const dedupRecord = (overrides) => ({
    round: 4,
    ts: "2026-08-29T00:04:00.000Z",
    dedupKey: "dedup-run:input:m1",
    roundKey: "dedup-run:input:m1",
    messages: [{ role: "user", content: [{ type: "text", text: "同一个输入轮" }] }],
    ...overrides,
  });
  const isDedupConflict = (error) => error?.code === "dedup_payload_conflict"
    && typeof error.key === "string" && error.key.length > 0
    && /^sha256:[0-9a-f]{24}$/u.test(String(error.existingFingerprint))
    && /^sha256:[0-9a-f]{24}$/u.test(String(error.incomingFingerprint))
    && String(error.existingFingerprint) !== String(error.incomingFingerprint)
    && String(error.message).includes(String(error.key));

  test(`${label}: 同 dedupKey 重放同 payload 是幂等 no-op（字段顺序不算差异）`, async () => {
    const store = await traced();
    const first = dedupRecord();
    await store.appendRound("dedup-run", first);
    // 逐字段同值但插入顺序不同（宿主/另一条代码路径重建同一条记录的真实形状）
    await store.appendRound("dedup-run", {
      messages: first.messages,
      roundKey: first.roundKey,
      dedupKey: first.dedupKey,
      ts: first.ts,
      round: first.round,
    });

    assert.deepEqual(await store.load("dedup-run"), [first]);
  });

  test(`${label}: 崩溃重跑形状（顶层 ts/round 漂了）仍判幂等，不得误判成冲突`, async () => {
    const store = await traced();
    const first = dedupRecord();
    await store.appendRound("dedup-run", first);
    // appendUserTurn 重跑同一 messageId 时就是这形状：dedupKey 稳、正文稳，
    // 但 ts = new Date() 而 round = store 现有最大 round，两个都会漂。误判成冲突
    // 会把「可安全重复的预写」变成抛错，比静默丢弃更砸契约。
    await store.appendRound("dedup-run", dedupRecord({
      round: 9,
      ts: "2026-09-01T00:00:00.000Z",
    }));

    const loaded = await store.load("dedup-run");
    assert.equal(loaded.length, 1, "幂等重放不得落第二行");
    assert.deepEqual(loaded[0], first, "先落的那条是事实，后到的只被当作重放");
  });

  test(`${label}: 同 dedupKey 异 payload 明确报冲突，既不覆盖也不静默丢弃`, async () => {
    const store = await traced();
    const first = dedupRecord();
    await store.appendRound("dedup-run", first);

    await assert.rejects(
      store.appendRound("dedup-run", dedupRecord({
        messages: [{ role: "user", content: [{ type: "text", text: "同一 key 却写了另一段正文" }] }],
      })),
      (error) => isDedupConflict(error) && error.differingFields.includes("messages"),
      "冲突错必须可判定：code + key + 两份 payload 指纹 + 差异字段",
    );

    // 不覆盖也不丢：盘上仍是原行，且原行内容一字未改
    assert.deepEqual(await store.load("dedup-run"), [first]);
    // 冲突不污染 store：同 payload 重放照旧幂等，新 key 照旧能写
    await store.appendRound("dedup-run", dedupRecord());
    await store.appendRound("dedup-run", dedupRecord({
      dedupKey: "dedup-run:input:m2",
      roundKey: "dedup-run:input:m2",
    }));
    assert.equal((await store.load("dedup-run")).length, 2);
  });

  test(`${label}: 数组顺序与嵌套字段是 payload 的一部分（顺序换了就是冲突）`, async () => {
    const store = await traced();
    await store.appendRound("dedup-run", {
      round: 5,
      dedupKey: "dedup-run:engine:round:5",
      messages: [
        { role: "assistant", content: [{ type: "text", text: "先" }] },
        { role: "user", content: [{ type: "text", text: "后" }] },
      ],
    });

    await assert.rejects(
      store.appendRound("dedup-run", {
        round: 5,
        dedupKey: "dedup-run:engine:round:5",
        messages: [
          { role: "user", content: [{ type: "text", text: "后" }] },
          { role: "assistant", content: [{ type: "text", text: "先" }] },
        ],
      }),
      isDedupConflict,
      "消息顺序是语义，不得当作噪声归一掉",
    );
  });

  test(`${label}: 宿主自有未知字段也算 payload（多一个字段就是冲突）`, async () => {
    const store = await traced();
    await store.appendRound("dedup-run", dedupRecord());

    await assert.rejects(
      store.appendRound("dedup-run", dedupRecord({ hostLedger: { written: true } })),
      (error) => isDedupConflict(error) && error.differingFields.includes("hostLedger"),
    );
  });

  test(`${label}: 回落到 roundKey 与隐式 <runId>:round:<n> 键时判据一致`, async () => {
    const store = await traced();
    // 只有 roundKey（dedupKey 缺失）——去重键回落到 roundKey，冲突判据不得退场
    await store.appendRound("roundkey-run", { round: 2, roundKey: "roundkey-run:round:2", messages: ["a"] });
    await assert.rejects(
      store.appendRound("roundkey-run", { round: 2, roundKey: "roundkey-run:round:2", messages: ["b"] }),
      (error) => isDedupConflict(error) && error.key === "roundkey-run:round:2",
    );
    // 两个键都缺失——store 自己造的 <runId>:round:<n> 同受约束
    await store.appendRound("implicit-run", { round: 7, messages: [{ role: "user", content: [] }] });
    await store.appendRound("implicit-run", { round: 7, messages: [{ role: "user", content: [] }] });
    assert.equal((await store.load("implicit-run")).length, 1, "隐式键的同 payload 重放仍幂等");
    await assert.rejects(
      store.appendRound("implicit-run", { round: 7, messages: [{ role: "user", content: ["x"] }] }),
      (error) => isDedupConflict(error) && error.key === "implicit-run:round:7",
    );
  });

  // ---- issue #1255（store v2 阶段 2-a）：events 通道（可选能力，照其余组同一守卫写法）------
  // 事件形状按设计稿 §2.3：`eventKey`（幂等键 `<kind>:<自然键>`）/ `kind` / `round?` / `payload?`
  // / `invocationId?` / `ts`。幂等/冲突与 `appendRound` 同口径（同一个 `appendGuarded` 编排，只是
  // 键换成行自带的 `eventKey`）；`ts`/`invocationId` 是墙钟/实例信封（`PAYLOAD_VOLATILE_FIELDS`，
  // 崩溃续跑重放必漂）⇒ 重放判幂等不判冲突。四个格子：保真保序 / 重放幂等 / 异 payload 冲突 /
  // 写侧守卫（被拒不落行，宿主拿到 `TypeError` 映 4xx）。
  const eventRecord = (overrides = {}) => ({
    eventKey: "cancel:t1",
    kind: "cancel",
    round: 2,
    payload: { extId: "t1", reason: "user-withdrew" },
    invocationId: "inv-0001",
    ts: "2026-12-28T00:02:00.000Z",
    ...overrides,
  });

  test(`${label}: 必需 events 通道：追加/读出逐字段保真、落盘顺序保留、不污染其余通道（#1255）`, async () => {
    const store = await traced();
    assertRequiredMethods(store); // 必需面：缺席当场红（issue #1261 评审①，不再 return 跳过）

    assert.deepEqual(await store.loadEvents("events-run"), [], "没写过 ⇒ []（不是 undefined/抛错）");
    const first = eventRecord();
    const second = eventRecord({
      eventKey: "quota-consumed:context_window_exceeded:3",
      kind: "quota-consumed",
      round: 3,
      payload: { window: "context_window_exceeded" },
    });
    const third = eventRecord({ eventKey: "termination:end_turn", kind: "termination", round: undefined });
    assert.equal(await store.appendEvent("events-run", first), true, "新 key ⇒ 落行返 true");
    assert.equal(await store.appendEvent("events-run", second), true);
    assert.equal(await store.appendEvent("events-run", third), true);

    const rows = await store.loadEvents("events-run");
    assert.deepEqual(rows.map((row) => row.eventKey),
      ["cancel:t1", "quota-consumed:context_window_exceeded:3", "termination:end_turn"],
      "读出顺序 = 落盘顺序（同 `listRecoveryRows` 口径，不排序不折叠）");
    assert.deepEqual(rows[0], first, "事件行逐字段保真（含 payload 嵌套与 invocationId/ts 信封）");
    assert.deepEqual(rows[1], second);
    // §2.3：`round` 是可选列——缺席的行读回来也不得被人造出 `round: 0`/`null`。
    assert.equal(Object.hasOwn(rows[2], "round"), false, "无 round 的事件行不得被填上假轮号");

    // 通道隔离：事件不进轮记录/原始行/恢复行（另开侧车的存在理由 = 轮记录读口零改动）。
    assert.deepEqual(await store.load("events-run"), [], "load() 永远看不到事件行");
    if (typeof store.loadRawRows === "function") {
      assert.deepEqual(await store.loadRawRows("events-run"), [], "loadRawRows() 也看不到事件行");
    }
    if (typeof store.listRecoveryRows === "function") {
      assert.deepEqual(await store.listRecoveryRows("events-run"), [], "事件也不进恢复行");
    }
    // 多 runId 隔离：另一个 run 的同键事件各自一份。
    assert.equal(await store.appendEvent("events-run-2", eventRecord()), true);
    assert.equal((await store.loadEvents("events-run")).length, 3, "别的 run 追加不浌到这个容器");
    requiredCell("events-append-load-order");
  });

  test(`${label}: events 同 eventKey 重放同 payload 是幂等 no-op（ts/invocationId 漂移不算差异，#1255）`, async () => {
    const store = await traced();
    assertRequiredMethods(store); // 必需面：缺席当场红（issue #1261 评审①，不再 return 跳过）

    const first = eventRecord();
    assert.equal(await store.appendEvent("events-idem", first), true);
    // 逐字段同值但插入顺序不同（重建同一事件）：幂等。
    assert.equal(await store.appendEvent("events-idem", {
      kind: first.kind, payload: first.payload, eventKey: first.eventKey,
      round: first.round, invocationId: first.invocationId, ts: first.ts,
    }), false, "同 eventKey 同 payload ⇒ false，不落第二行");
    // 崩溃续跑形状：`ts` 与 `invocationId`（新一次 runToolLoop 的 uuid）必漂——与 appendRound 的
    // 「崩溃重跑 ts/round 漂了仍判幂」同一口径；误判成冲突会把可安全重复的重放变成抛错。
    assert.equal(await store.appendEvent("events-idem", eventRecord({
      ts: "2026-12-29T00:00:00.000Z",
      invocationId: "inv-0002",
    })), false, "ts/invocationId 漂移仍判幂等，不得误判成冲突");

    const rows = await store.loadEvents("events-idem");
    assert.equal(rows.length, 1, "幂等重放不得落第二行");
    assert.deepEqual(rows[0], first, "先落的那条是事实，后到的只被当作重放");
    // 同一事实的同类不同事件（自然键不同 ⇒ eventKey 不同）照常各落一行。
    assert.equal(await store.appendEvent("events-idem", eventRecord({
      eventKey: "cancel:t2", payload: { extId: "t2", reason: "user-withdrew" },
    })), true);
    assert.equal((await store.loadEvents("events-idem")).length, 2);
    requiredCell("events-idempotent-replay");
  });

  test(`${label}: events 同 eventKey 异 payload 明确报冲突，既不覆盖也不静默丢弃（#1255）`, async () => {
    const store = await traced();
    assertRequiredMethods(store); // 必需面：缺席当场红（issue #1261 评审①，不再 return 跳过）

    const first = eventRecord();
    await store.appendEvent("events-conflict", first);
    await assert.rejects(
      store.appendEvent("events-conflict", eventRecord({ payload: { extId: "t1", reason: "别的理由" } })),
      (error) => isDedupConflict(error) && error.key === "cancel:t1"
        && error.differingFields.includes("payload"),
      "冲突错必须可判定：code + key（= eventKey）+ 两份指纹 + 差异字段；消息里的 key 就是幂等键",
    );
    // 不覆盖也不丢：盘上仍是原行，且原行内容一字未改。
    assert.deepEqual(await store.loadEvents("events-conflict"), [first]);
    // 冲突不污染 store：同 payload 重放照旧幂等，新 key 照旧能写。
    assert.equal(await store.appendEvent("events-conflict", eventRecord()), false);
    assert.equal(await store.appendEvent("events-conflict", eventRecord({
      eventKey: "whiteboard-update:3", kind: "whiteboard-update", payload: { text: "board" },
    })), true);
    assert.equal((await store.loadEvents("events-conflict")).length, 2);
    requiredCell("events-dedup-conflict");
  });

  test(`${label}: events 写侧守卫：缺/非串/空串 eventKey 与非整数 round 当场拒收（TypeError，不落一行，#1255）`, async () => {
    const store = await traced();
    assertRequiredMethods(store); // 必需面：缺席当场红（issue #1261 评审①，不再 return 跳过）

    // 类型是契约的一部分：宿主只把 TypeError 映射成 4xx（#811 同一纪律）。消息必须点名入口。
    const missingKey = [
      ["压根没有 eventKey", { kind: "cancel", round: 1 }],
      ["eventKey 为空串", { eventKey: "", kind: "cancel" }],
      ["eventKey 是数字", { eventKey: 7, kind: "cancel" }],
      ["eventKey 是 null", { eventKey: null, kind: "cancel" }],
    ];
    for (const [situation, event] of missingKey) {
      await assert.rejects(
        () => store.appendEvent("events-guard", event),
        (error) => {
          assert.ok(error instanceof TypeError, `${situation}：必须 TypeError，实得 ${String(error)}`);
          assert.match(error.message, /^appendEvent: /u, `${situation}：必须点名入口，实得 ${error?.message}`);
          return true;
        },
        `${situation} 必须当场拒掉`,
      );
    }
    // round 可选但非法：在场则与轮记录同判据（非安全整数 ⇒ TypeError，消息同式）。
    await assert.rejects(
      () => store.appendEvent("events-guard", { eventKey: "cancel:t9", kind: "cancel", round: "3" }),
      (error) => error instanceof TypeError
        && /^appendEvent: /u.test(error.message)
        && /not a safe integer/u.test(error.message)
        && error.message.includes('"3" (string)'),
      "round 带在场就必须是安全整数（与 appendRound 同式，点名值与类型）",
    );
    // 被拒的写一行都不留。
    assert.deepEqual(await store.loadEvents("events-guard"), [], "被拒的写一行都不落");
    // 正向对照：无 round 合法；round=0 合法（守卫只挡不可用值）。
    assert.equal(await store.appendEvent("events-guard", {
      eventKey: "termination:end_turn", kind: "termination",
    }), true);
    assert.equal(await store.appendEvent("events-guard", {
      eventKey: "governance:seed:0", kind: "governance", round: 0,
    }), true);
    assert.equal((await store.loadEvents("events-guard")).length, 2, "合法写不受影响");
    requiredCell("events-write-guards");
  });

  // issue #1270（store v2 3-a-1）：**messages 通道**（§2.1 形状 `{ round, seq, role, origin, message,
  // extId?, ts }`）是**必需**面。幂等键 = `(round, seq)`（`recordKey` 回落链首位），`ts` 是墙钟信封
  // （重放必漂）⇒ 不进 payload；`extId` 另走 UNIQUE（`ext:<extId>`）。五个格子：保真保序 / 重放幂等 /
  // 异 payload 冲突 / `extId` 唯一 / 写侧守卫（被拒不落行，宿主拿 `TypeError` 映 4xx）。
  const messageRecord = (overrides = {}) => ({
    round: 1,
    seq: 0,
    role: "assistant",
    origin: "model",
    message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
    ts: "2026-12-29T00:00:00.000Z",
    ...overrides,
  });

  test(`${label}: 必需 messages 通道：追加/读出逐字段保真、追加顺序保留、不污染其余通道（#1270）`, async () => {
    const store = await traced();
    assertRequiredMethods(store);
    assert.deepEqual(await store.loadMessages("m-order"), [], "没写过 ⇒ []（不是 undefined/抛错）");
    const a = messageRecord();
    const b = messageRecord({
      round: 1, seq: 1, role: "user", origin: "host",
      message: { role: "user", content: [{ type: "text", text: "next" }] }, extId: "host-42",
    });
    const c = messageRecord({
      round: 2, seq: 0, origin: "tool",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    });
    assert.equal(await store.appendMessage("m-order", a), true, "新 (round,seq) ⇒ 落行返 true");
    assert.equal(await store.appendMessage("m-order", b), true);
    assert.equal(await store.appendMessage("m-order", c), true);
    const rows = await store.loadMessages("m-order");
    assert.deepEqual(rows.map((r) => `${r.round}:${r.seq}`), ["1:0", "1:1", "2:0"],
      "读出顺序 = 追加顺序（不排序、不折叠，与 loadEvents 同口径）");
    assert.deepEqual(rows[0], a, "消息行逐字段保真（message 对象逐字存）");
    assert.deepEqual(rows[1], b, "extId 在场逐字段保真");
    assert.equal(Object.hasOwn(rows[0], "extId"), false, "没写 extId 的行不得被造出 extId");
    // 通道隔离：messages **不**进轮记录、也不进恢复行（另开侧车的存在理由 = 轮记录读口零改动）。
    // issue #1274（阶段 3-a-2）改了其中两条：读侧投影把侧车行拼回折叠层的**未折叠输入** ⇒ 折叠型
    // 实现（内置两个 store）的 `load()` / `loadRawRows()` **现在看得见**它们（旧消息行形状，
    // `dedupKey` / `roundKey` 由 `(round, seq)` 派生）。契约不强制宿主自己折叠（不折叠是合法的，
    // `resume-manager` 会再折一次）⇒ 这一格按实现形状分两钉，两钉都不是「随便」：
    //   · 交得出行 ⇒ 形状必须是旧消息行（地址、`messages:[message]`、`(round,seq)` 就位逐字钉）；
    //   · 一行不交 ⇒ 必须是**真的没进轮通道**（空数组），而不是交出一堆没地址的残行；侧车本身
    //     仍必须能经 `loadMessages` 逐字读出（上面三条钉着）。第三种形状（部分投影）不允许。
    const projectedRows = await store.load("m-order");
    if (projectedRows.length > 0) {
      assert.deepEqual(projectedRows.map((row) => `${String(row.round)}:${String(row.seq)}`),
        ["1:0", "1:1", "2:0"], "#1274：折叠型实现的 load() 看得见侧车行，按 (round,seq) 就位");
      assert.deepEqual(projectedRows.map((row) => row.kind), ["message", "message", "message"],
        "投影出来的行是旧消息行形状（kind:「message」 + seq）⇒ 折叠层与所有拿原始行做判据的读口零改动");
      assert.equal(projectedRows[0].dedupKey, "m-order:msg:1:0", "派生兼容列：行地址与旧 dedupKey 逐字同形");
      assert.equal(projectedRows[0].roundKey, "m-order:round:1", "roundKey 同理由 (round,seq) 确定性派生");
      assert.deepEqual(projectedRows[0].messages, [a.message], "正文逐字回落到 messages:[message]");
      if (typeof store.loadRawRows === "function") {
        assert.deepEqual((await store.loadRawRows("m-order")).map((row) => `${String(row.round)}:${String(row.seq)}`),
          ["1:0", "1:1", "2:0"], "loadRawRows() 同一条腿：原始行就是 load() 的未折叠输入");
      }
    } else {
      assert.deepEqual(projectedRows, [],
        "#1274：不折叠的实现里侧车行不得进轮通道（要么整批按旧形状投影，要么一行都不交）");
      assert.equal((await store.loadMessages("m-order")).length, 3,
        "不折叠也不许丢：侧车行必须仍然能经 `loadMessages` 读出");
    }
    if (typeof store.listRecoveryRows === "function") {
      assert.deepEqual(await store.listRecoveryRows("m-order"), [], "消息也不进恢复行");
    }
    // 多 runId 隔离。
    assert.equal(await store.appendMessage("m-order-2", messageRecord()), true);
    assert.equal((await store.loadMessages("m-order")).length, 3, "别的 run 追加不污染这个容器");
    requiredMessageCell("messages-append-load-order");
  });

  test(`${label}: messages 同 (round,seq) 重放同 payload 是幂等 no-op（ts 漂移不算差异，#1270）`, async () => {
    const store = await traced();
    assertRequiredMethods(store);
    const first = messageRecord();
    assert.equal(await store.appendMessage("m-idem", first), true);
    assert.equal(await store.appendMessage("m-idem", {
      message: first.message, seq: first.seq, round: first.round, role: first.role,
      origin: first.origin, ts: first.ts,
    }), false, "同 (round,seq) 同 payload ⇒ false，不落第二行");
    assert.equal(await store.appendMessage("m-idem", messageRecord({
      ts: "2026-12-30T09:00:00.000Z",
    })), false, "ts 墙钟漂移仍判幂等，不得误判成冲突");
    assert.equal((await store.loadMessages("m-idem")).length, 1, "幂等重放不得落第二行");
    // 同轮换 seq：新键，照常落行。
    assert.equal(await store.appendMessage("m-idem", messageRecord({ seq: 1 })), true);
    assert.equal((await store.loadMessages("m-idem")).length, 2);
    requiredMessageCell("messages-idempotent-replay");
  });

  test(`${label}: messages 同 (round,seq) 异 payload 明确报冲突，既不覆盖也不静默丢弃（#1270）`, async () => {
    const store = await traced();
    assertRequiredMethods(store);
    const first = messageRecord();
    await store.appendMessage("m-conflict", first);
    await assert.rejects(
      () => store.appendMessage("m-conflict", messageRecord({
        message: { role: "assistant", content: [{ type: "text", text: "不同正文" }] },
      })),
      (error) => isDedupConflict(error) && error.key === "1:0"
        && error.differingFields.includes("message"),
      "冲突错必须可判定：code + key（= round:seq）+ 两份指纹 + 差异字段；消息里的 key 就是幂等键",
    );
    assert.deepEqual(await store.loadMessages("m-conflict"), [first], "不覆盖也不丢：盘上仍是原行");
    assert.equal(await store.appendMessage("m-conflict", messageRecord()), false, "同 payload 重放照旧幂等");
    assert.equal(await store.appendMessage("m-conflict", messageRecord({ round: 3, seq: 0 })), true, "新键照旧能写");
    assert.equal((await store.loadMessages("m-conflict")).length, 2);
    requiredMessageCell("messages-dedup-conflict");
  });

  test(`${label}: messages extId 唯一：同 extId 同 payload 幂等、异 payload 冲突（key = ext:<extId>，#1270）`, async () => {
    const store = await traced();
    assertRequiredMethods(store);
    const base = messageRecord({ extId: "host-msg-1" });
    assert.equal(await store.appendMessage("m-ext", base), true);
    // 同 extId + 同 payload（轮/序不同也算同一宿主消息的重放）⇒ 幂等 false，不落第二行。
    assert.equal(await store.appendMessage("m-ext", messageRecord({
      round: 5, seq: 0, extId: "host-msg-1", ts: "2026-12-31T00:00:00.000Z",
    })), false, "同 extId 同 payload ⇒ 幂等 false（UNIQUE (key, ext_id)）");
    assert.equal((await store.loadMessages("m-ext")).length, 1, "extId 重放不得落第二行");
    // 同 extId + 异 payload ⇒ 冲突，key = ext:<extId>。
    await assert.rejects(
      () => store.appendMessage("m-ext", messageRecord({
        round: 6, seq: 0, extId: "host-msg-1",
        message: { role: "assistant", content: [{ type: "text", text: "同 extId 换了正文" }] },
      })),
      (error) => isDedupConflict(error) && error.key === "ext:host-msg-1",
      "同 extId 异 payload ⇒ TranscriptDedupConflictError，key = ext:<extId>",
    );
    assert.equal((await store.loadMessages("m-ext")).length, 1, "extId 冲突不落行");
    // 不同 extId 的两条消息各自落行。
    assert.equal(await store.appendMessage("m-ext", messageRecord({
      round: 7, seq: 0, extId: "host-msg-2",
      message: { role: "assistant", content: [{ type: "text", text: "另一条宿主消息" }] },
    })), true);
    assert.equal((await store.loadMessages("m-ext")).length, 2);
    requiredMessageCell("messages-extid-uniqueness");
  });

  test(`${label}: messages 写侧守卫：round/seq/role/origin/message/extId/ts 不合形状当场拒收（TypeError，不落一行，#1270）`, async () => {
    const store = await traced();
    assertRequiredMethods(store);
    const cases = [
      ["round 是字符串", messageRecord({ round: "3" }), /not a safe integer/u, '"3" (string)'],
      ["seq 是负数", messageRecord({ seq: -1 }), /non-negative safe integer/u, undefined],
      ["seq 是小数", messageRecord({ seq: 1.5 }), /non-negative safe integer/u, undefined],
      ["role 越界", messageRecord({ role: "critic" }), /closed set/u, undefined],
      ["origin 越界", messageRecord({ origin: "alien" }), /closed set/u, undefined],
      ["message 非对象", messageRecord({ message: "just text" }), /not a message object/u, undefined],
      ["extId 空串", messageRecord({ extId: "" }), /extId/u, undefined],
      ["ts 非串（数字）", messageRecord({ ts: 1700000000000 }), /present but not a string/u, undefined],
    ];
    for (const [situation, row, pattern, contains] of cases) {
      await assert.rejects(
        () => store.appendMessage("m-guard", row),
        (error) => {
          assert.ok(error instanceof TypeError, `${situation}：必须 TypeError，实得 ${String(error)}`);
          assert.match(error.message, /^appendMessage: /u, `${situation}：必须点名入口`);
          assert.match(error.message, pattern, `${situation}：消息要指认问题字段`);
          if (contains !== undefined) {
            assert.ok(error.message.includes(contains), `${situation}：要点名收到的值与类型，实得 ${error.message}`);
          }
          return true;
        },
        `${situation} 必须当场拒掉`,
      );
    }
    assert.deepEqual(await store.loadMessages("m-guard"), [], "被拒的写一行都不落");
    // 正向对照：round=0/seq=0 合法；extId 缺席合法（守卫只挡不可用值）。
    assert.equal(await store.appendMessage("m-guard", messageRecord({
      round: 0, seq: 0, origin: "engine", extId: undefined,
    })), true, "round:0/seq:0 与无 extId 的合法写不受影响");
    assert.equal((await store.loadMessages("m-guard")).length, 1);
    requiredMessageCell("messages-write-guards");
  });

  // ---- issue #739：守卫成对的收尾核对 -------------------------------------------------。
  // 单向守卫（修前 :423 那个 loadRawRows 守卫的原型）会把「内置 store 把实现删了」变成全绿隐身：
  // 缺席就 return，套件不知道这份实现**本该**提供该能力。本条把三个方向同时钉住：
  //   缺席 ⇒ 每一格都必须记 `skipped`（且只许缺席的才能是 skipped）；
  //   实现 ⇒ 每一格都必须记 `exercised`，且组内每个方法都被真的调过（调用计数器）；
  //   声明（options.optionalCapabilities）⇒ 必须实现，且必须跑到 exercised——内置 store
  //   把 `loadRawRows` 删掉就会同时踏两条：声明了却没实现 + 格子从 exercised 退成 skipped。
  test(`${label}: 能力守卫成对——缺席即记账跳过、实现即真断言并计数（issue #739）`, async () => {
    const store = await traced();
    // 收尾核对自己都要进账，否则下面任何一句 assert 被删都没人知道（格子清单里没它）。
    const has = (capability) => probeCapability(store, capability);
    // issue #1261（store v2 阶段 2-d）：`runState` / `runStateStatus` 两组随快照通道一起删除，
    // 「整组在场 ⇒ 可跑」不再需要任何特例。
    const runnable = (capability) => has(capability);
    // 0) 名单与格子清单自洽：每个能力都有格子，格子只指向已知能力，声明的名字必须是已知能力名。
    for (const capability of Object.keys(OPTIONAL_CAPABILITIES)) {
      assert.ok(Array.isArray(CAPABILITY_CELLS[capability]) && CAPABILITY_CELLS[capability].length > 0,
        `${label}: 能力 ${capability} 没有在 CAPABILITY_CELLS 里登记格子 ⇒ 它的守卫无人核对`);
    }
    for (const capability of Object.keys(CAPABILITY_CELLS)) {
      assert.ok(OPTIONAL_CAPABILITIES[capability] !== undefined,
        `${label}: CAPABILITY_CELLS 里的 ${capability} 不在 OPTIONAL_CAPABILITIES 名单里（手拄了或漏删）`);
    }
    for (const capability of declaredCapabilities ?? []) {
      assert.ok(OPTIONAL_CAPABILITIES[capability] !== undefined,
        `${label}: optionalCapabilities 声明了未知能力 ${capability}（拼错了，或名单已改名）`);
    }
    const knownKeys = new Set(Object.entries(CAPABILITY_CELLS)
      .flatMap(([capability, cells]) => cells.map((cell) => verdictKey(capability, cell))));
    for (const key of verdicts.keys()) {
      assert.ok(knownKeys.has(key), `${label}: 判决账里出现未登记的格子 ${key}（新增守卫格子却没进 CAPABILITY_CELLS）`);
    }

    for (const [capability, cells] of Object.entries(CAPABILITY_CELLS)) {
      const implemented = has(capability);
      const declared = declaredCapabilities?.has(capability) ?? false;
      if (declared && !implemented) {
        assert.fail(`${label}: 声明提供可选能力 ${capability}，但 store 上没有整组方法（${OPTIONAL_CAPABILITIES[capability].join("/")}）`
          + ` ⇒ 实现被删了；守卫不许把它当「宿主本来就没选这个能力」静默跳过`);
      }

      const runnableNow = runnable(capability);
      for (const cell of cells) {
        const key = verdictKey(capability, cell);
        const outcome = verdicts.get(key);
        assert.ok(outcome !== undefined, `${label}: 守卫格子 ${key} 没有判决记录 ⇒ 那一格被删了或提前 return 了（绕过了守卫）`);
        if (implemented) {
          assert.equal(outcome, "exercised",
            `${label}: ${capability} 已整组实现，格子 ${cell} 的判决却是 ${outcome}（pending = 守卫说在场但断言没跑完；skipped = 守卫把实现当缺席）`);
        } else {
          assert.equal(outcome, "skipped",
            `${label}: ${capability} 整组缺席，格子 ${cell} 必须是 skipped，实测 ${String(outcome)}`);
        }
      }

      if (runnableNow) {
        const silent = OPTIONAL_CAPABILITIES[capability].filter((method) => (calls.get(method) ?? 0) === 0);
        assert.deepEqual(silent, [],
          `${label}: ${capability} 已实现且本套件逐格都判了 exercised，但这些方法一次都没被调用：${silent.join("/")}`
          + ` ⇒ 调用计数器与判决矛盾（守卫只看了 typeof，没看真的调没调）`);
      } else {
        for (const method of OPTIONAL_CAPABILITIES[capability]) {
          assert.equal(calls.get(method) ?? 0, 0,
            `${label}: ${capability} 没整组实现，方法 ${method} 却被调了 ${String(calls.get(method))} 次 ⇒ 守卫漏了半实现情形`);
        }
      }
    }
  });
  // issue #1261（store v2 阶段 2-d）：run-state 快照通道的四个契约方法已被**移除**（破坏性变更）。
  // 这条正向钉住「移除」本身：任何实现再把这四格挂回实例上就红——同时也是本单「删四方法」
  // 那条反向证（把方法加回去 ⇒ 测试红）。
  test(`${label}: run-state 快照四方法已移出契约面（issue #1261）`, async () => {
    const store = await createStore();
    for (const method of ["saveRunState", "loadRunState", "markRunState", "loadRunStateStatus"]) {
      assert.equal(store[method], undefined,
        `${label} 仍暴露 ${method}() —— 快照通道已删，这四个写读口不该再出现在契约面上`);
    }
  });

  // issue #1261（阶段 2-d 评审①）：events 是**必需**面 ⇒ 除了方法在场，还要求四格真跑过。
  // 只钉方法在场不够：删掉任一 events 用例，格子从判决账上消失，而方法面照样齐全。
  test(`${label}: events 四格必须真跑过（必需面不许被跳过，issue #1261）`, async () => {
    assert.deepEqual(
      REQUIRED_EVENT_CELLS.map((cell) => [cell, requiredVerdicts.get(cell) ?? "missing"]),
      REQUIRED_EVENT_CELLS.map((cell) => [cell, "exercised"]),
      `${label}: 必需 events 守卫格子必须逐格记 exercised（缺失/跳过 ⇒ 该通道没被真验过）`,
    );
    const store = await createStore();
    for (const method of REQUIRED_TRANSCRIPT_METHODS) {
      assert.equal(typeof store[method], "function", `${label}: 必需契约方法 ${method} 不在场`);
    }
  });

  // issue #1270（store v2 阶段 3-a-1）：messages 是**必需**面 ⇒ 除了方法在场，还要求五格真跑过。
  // 只钉方法在场不够：删掉任一 messages 用例，格子从判决账上消失，而方法面照样齐全。
  test(`${label}: messages 五格必须真跑过（必需面不许被跳过，issue #1270）`, async () => {
    assert.deepEqual(
      REQUIRED_MESSAGE_CELLS.map((cell) => [cell, requiredVerdicts.get(cell) ?? "missing"]),
      REQUIRED_MESSAGE_CELLS.map((cell) => [cell, "exercised"]),
      `${label}: 必需 messages 守卫格子必须逐格记 exercised（缺失/跳过 ⇒ 该通道没被真验过）`,
    );
    const store = await createStore();
    for (const method of ["appendMessage", "loadMessages"]) {
      assert.equal(typeof store[method], "function", `${label}: 必需契约方法 ${method} 不在场`);
    }
  });
}

